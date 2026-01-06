const express = require('express');
const axios = require('axios');
require('dotenv').config();

const app = express();
app.use(express.json());
app.use(express.static('public'));

const SHOPIFY_API = `https://${process.env.SHOP_URL}/admin/api/2026-01/graphql.json`;
const PORT = 3000;

// PHASE 2: Webhook to expand order
app.post('/webhooks/orders/create', async (req, res) => {
    const order = req.body;
    if (order.tags && order.tags.includes('TRY_AND_BUY')) {
        const mainItem = order.line_items[0];
        await expandOrder(order.admin_graphql_api_id, mainItem.product_id, mainItem.variant_id);
    }
    res.status(200).send('OK');
});

async function expandOrder(orderId, productId, currentVariantId) {
    const query = `query($id: ID!) { product(id: $id) { variants(first: 10) { nodes { id } } } }`;
    try {
        const res = await axios.post(SHOPIFY_API, { query, variables: { id: `gid://shopify/Product/${productId}` } },
            { headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN } });

        const variants = res.data.data.product.variants.nodes;
        const idx = variants.findIndex(v => v.id.includes(currentVariantId));
        const extraIds = [variants[idx - 1], variants[idx + 1]].filter(Boolean).map(v => v.id);

        const mutation = `mutation($input: MetafieldsSetInput!) { metafieldsSet(metafields: [$input]) { userErrors { message } } }`;
        await axios.post(SHOPIFY_API, {
            query: mutation,
            variables: { input: { ownerId: orderId, namespace: "try_buy", key: "extra_items", value: JSON.stringify(extraIds), type: "list.variant_reference" } }
        }, { headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN } });
        console.log("🚀 Order Expanded with Metafields");
    } catch (err) { console.error("Expansion Error:", err.message); }
}

// FETCH ORDERS: Dashboard (TRY_AND_BUY) vs Rider (IN_TRANSIT)
app.get('/api/orders', async (req, res) => {
    const type = req.query.status || 'TRY_AND_BUY';
    const query = `{
      orders(first: 10, query: "tag:${type}", reverse: true) {
        nodes {
          id name tags
          lineItems(first: 5) { nodes { title variant { id title price inventoryItem { id } } } }
          metafield(namespace: "try_buy", key: "extra_items") { value }
        }
      }
    }`;
    try {
        const response = await axios.post(SHOPIFY_API, { query }, { headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN } });
        let orders = response.data.data.orders.nodes || [];

        // ENHANCEMENT: Fetch details for extra items if they exist
        for (let order of orders) {
            order.items = order.lineItems.nodes.map(i => ({
                id: i.variant.id,
                title: i.title + (i.variant.title !== 'Default Title' ? ` (${i.variant.title})` : ''),
                inventoryItemId: i.variant.inventoryItem.id,
                price: i.variant.price,
                type: 'Original'
            }));

            if (order.metafield && order.metafield.value) {
                try {
                    const extraIds = JSON.parse(order.metafield.value);
                    if (extraIds.length > 0) {
                        // Fetch variant details for these IDs
                        const variantQuery = `{
                            nodes(ids: ${JSON.stringify(extraIds)}) {
                                ... on ProductVariant {
                                    id title price product { title }
                                    inventoryItem { id }
                                }
                            }
                        }`;
                        const vRes = await axios.post(SHOPIFY_API, { query: variantQuery }, { headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN } });
                        const extras = vRes.data.data.nodes.map(v => ({
                            id: v.id,
                            title: `${v.product.title} (${v.title})`,
                            inventoryItemId: v.inventoryItem.id,
                            price: v.price,
                            type: 'Try & Buy Extra'
                        }));
                        order.items.push(...extras);
                    }
                } catch (e) {
                    console.error("Error parsing extra items:", e.message);
                }
            }
        }

        res.json(orders);
    } catch (err) {
        console.error(err);
        res.status(500).json([]);
    }
});

// OPS: Add extra item to order (saved in Metafield)
app.post('/api/orders/add-item', async (req, res) => {
    const { orderId, variantId } = req.body;

    try {
        // 1. Get current extras
        const getQuery = `{ order(id: "${orderId}") { metafield(namespace: "try_buy", key: "extra_items") { value } } }`;
        const getRes = await axios.post(SHOPIFY_API, { query: getQuery }, { headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN } });

        let currentExtras = [];
        const mf = getRes.data.data.order.metafield;
        if (mf && mf.value) {
            currentExtras = JSON.parse(mf.value);
        }

        // 2. Add new item
        if (!currentExtras.includes(variantId)) {
            currentExtras.push(variantId);

            const mutation = `mutation($input: MetafieldsSetInput!) { metafieldsSet(metafields: [$input]) { userErrors { message } } }`;
            await axios.post(SHOPIFY_API, {
                query: mutation,
                variables: { input: { ownerId: orderId, namespace: "try_buy", key: "extra_items", value: JSON.stringify(currentExtras), type: "list.variant_reference" } }
            }, { headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN } });
        }
        res.json({ success: true, allItems: currentExtras });
    } catch (err) {
        console.error(err);
        res.status(500).send(err.message);
    }
});

// OPS: Get Recommendations
app.get('/api/products/recommendations', async (req, res) => {
    // Ideally this uses Shopify's Recommendation API or just searches for similar products
    // For simplicity, we'll just fetch some products
    const query = `{
        products(first: 5) {
            nodes {
                id title
                variants(first: 3) {
                    nodes { id title }
                }
            }
        }
    }`;
    try {
        const response = await axios.post(SHOPIFY_API, { query }, { headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN } });
        res.json(response.data.data.products.nodes);
    } catch (err) {
        res.status(500).json([]);
    }
});

// PHASE 3: Move to Rider (Available -> Reserved)
app.post('/api/orders/pack', async (req, res) => {
    const { orderId, inventoryItemIds } = req.body;
    const STORE_ID = 'gid://shopify/Location/73551085702';
    const RIDER_ID = 'gid://shopify/Location/73551184006';
    const referenceDocumentUri = `gid://trybuy/OrderPack/${orderId.split('/').pop()}`;

    // 1. Activate Inventory at Rider Location (Required before adjusting)
    // We build a mutation with aliases for each item
    const activationMutationParts = inventoryItemIds.map((id, idx) => `
        item${idx}: inventoryActivate(inventoryItemId: "${id}", locationId: "${RIDER_ID}") {
            userErrors { message }
        }
    `);

    const activationMutation = `mutation { ${activationMutationParts.join('\n')} }`;

    try {
        console.log(`🔌 Activating ${inventoryItemIds.length} items at Rider Location...`);
        const actRes = await axios.post(SHOPIFY_API, { query: activationMutation }, {
            headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN }
        });

        // Check activation errors (ignoring "already stocked" if that's an error, though usually it just succeeds)
        // Actually inventoryActivate returns error if already active? No, usually idempotent-ish or specific error.
        // We'll log but proceed unless critical.
        if (actRes.data.errors) {
            console.error("Activation System Errors:", JSON.stringify(actRes.data.errors));
        }
        // User errors?
        const actData = actRes.data.data;
        if (actData) {
            Object.values(actData).forEach(result => {
                if (result && result.userErrors && result.userErrors.length > 0) {
                    console.warn("Activation Warning:", JSON.stringify(result.userErrors));
                }
            });
        }
    } catch (e) {
        console.error("Activation Failed:", e.message);
        // We proceed? If activation failed, transfer might fail, but let's try.
    }

    // 2. Transfer Stock
    // Use dynamic mutation like settle just to be safe, though pack always increases rider/decreases store
    const mutation = `
    mutation adjustForTransfer($source: InventoryAdjustQuantitiesInput!, $dest: InventoryAdjustQuantitiesInput!) {
      decrease: inventoryAdjustQuantities(input: $source) { userErrors { message } }
      increase: inventoryAdjustQuantities(input: $dest) { userErrors { message } }
      tagsAdd(id: "${orderId}", tags: ["IN_TRANSIT"]) { node { id } }
      tagsRemove(id: "${orderId}", tags: ["TRY_AND_BUY"]) { node { id } }
    }`;

    const variables = {
        source: {
            reason: "other",
            name: "available", // Take from Store Available
            referenceDocumentUri,
            changes: inventoryItemIds.map(id => ({ inventoryItemId: id, locationId: STORE_ID, delta: -1 }))
        },
        dest: {
            reason: "other",
            name: "available", // Give to Rider Available
            referenceDocumentUri,
            changes: inventoryItemIds.map(id => ({ inventoryItemId: id, locationId: RIDER_ID, delta: 1 }))
        }
    };

    try {
        const response = await axios.post(SHOPIFY_API, { query: mutation, variables }, {
            headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN }
        });

        const data = response.data.data;
        let userErrors = [];
        if (data.decrease && data.decrease.userErrors.length > 0) userErrors.push(...data.decrease.userErrors);
        if (data.increase && data.increase.userErrors.length > 0) userErrors.push(...data.increase.userErrors);

        if (userErrors.length > 0) {
            console.error("❌ Pack User Errors:", JSON.stringify(userErrors, null, 2));
            return res.status(400).send(userErrors);
        }

        console.log(`📦 Stock moved from Store to Rider for Order ${orderId}`);
        res.json({ success: true });
    } catch (err) {
        console.error("❌ Pack System Error:", err.message);
        res.status(500).send(err.message);
    }
});

// PHASE 4: Final Settlement (Reserved -> Sold/Available)
app.post('/api/orders/settle', async (req, res) => {
    const { orderId, keptItemIds, returnedItemIds } = req.body;
    const STORE_ID = 'gid://shopify/Location/73551085702';
    const RIDER_ID = 'gid://shopify/Location/73551184006';
    const referenceDocumentUri = `gid://trybuy/OrderSettle/${orderId.split('/').pop()}`;

    // 1. Activate Returned Items at Store (Just in case they aren't stocked there)
    if (returnedItemIds.length > 0) {
        const activationMutationParts = returnedItemIds.map((id, idx) => `
            item${idx}: inventoryActivate(inventoryItemId: "${id}", locationId: "${STORE_ID}") {
                userErrors { message }
            }
        `);
        const activationMutation = `mutation { ${activationMutationParts.join('\n')} }`;
        try {
            console.log(`🔌 Activating ${returnedItemIds.length} returned items at Store...`);
            await axios.post(SHOPIFY_API, { query: activationMutation }, {
                headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN }
            });
        } catch (e) {
            console.error("Store Activation Warning:", e.message);
        }
    }

    // 2. Build Settlement Mutation
    let mutationParts = [];
    let variables = {};
    let variableDefs = [];

    const allRiderItems = [...keptItemIds, ...returnedItemIds];

    if (allRiderItems.length > 0) {
        mutationParts.push(`removeRider: inventoryAdjustQuantities(input: $rider) { userErrors { message } }`);
        variableDefs.push(`$rider: InventoryAdjustQuantitiesInput!`);
        variables.rider = {
            reason: "other",
            name: "available",
            referenceDocumentUri,
            changes: allRiderItems.map(id => ({ inventoryItemId: id, locationId: RIDER_ID, delta: -1 }))
        };
    }

    if (returnedItemIds.length > 0) {
        mutationParts.push(`returnStore: inventoryAdjustQuantities(input: $store) { userErrors { message } }`);
        variableDefs.push(`$store: InventoryAdjustQuantitiesInput!`);
        variables.store = {
            reason: "other",
            name: "available",
            referenceDocumentUri,
            changes: returnedItemIds.map(id => ({ inventoryItemId: id, locationId: STORE_ID, delta: 1 }))
        };
    }

    mutationParts.push(`tagsAdd(id: "${orderId}", tags: ["SETTLED"]) { node { id } }`);
    mutationParts.push(`tagsRemove(id: "${orderId}", tags: ["IN_TRANSIT"]) { node { id } }`);

    const mutation = `mutation settle(${variableDefs.join(', ')}) {
        ${mutationParts.join('\n')}
    }`;

    try {
        console.log("Settling Order:", orderId);
        const response = await axios.post(SHOPIFY_API, { query: mutation, variables }, {
            headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN }
        });

        if (response.data.errors) {
            console.error("❌ Settle System Errors:", JSON.stringify(response.data.errors, null, 2));
            return res.status(500).send(response.data.errors);
        }

        const data = response.data.data;
        let hasErrors = false;

        if (data.removeRider && data.removeRider.userErrors.length > 0) {
            console.error("❌ Settle Error (Rider Removal):", JSON.stringify(data.removeRider.userErrors));
            hasErrors = true;
        }
        if (data.returnStore && data.returnStore.userErrors.length > 0) {
            console.error("❌ Settle Error (Store Return):", JSON.stringify(data.returnStore.userErrors));
            hasErrors = true;
        }

        if (hasErrors) return res.status(400).send("Inventory Error");

        console.log(`✅ Order ${orderId} settled. Inventory Updated.`);
        res.json({ success: true, data: response.data.data });
    } catch (err) {
        console.error("❌ Settle Network Error:", err.message);
        res.status(500).send(err.message);
    }
});

app.listen(PORT, () => console.log(`🚀 System Live on Port ${PORT}`));