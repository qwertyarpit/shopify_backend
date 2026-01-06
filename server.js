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
        const extraIds = [variants[idx-1], variants[idx+1]].filter(Boolean).map(v => v.id);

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
          lineItems(first: 5) { nodes { title variant { id inventoryItem { id } } } }
          metafield(namespace: "try_buy", key: "extra_items") { value }
        }
      }
    }`;
    try {
        const response = await axios.post(SHOPIFY_API, { query }, { headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN } });
        res.json(response.data.data.orders.nodes || []);
    } catch (err) { res.status(500).json([]); }
});

// PHASE 3: Move to Rider (Available -> Reserved)
app.post('/api/orders/pack', async (req, res) => {
    const { orderId, inventoryItemIds } = req.body;
    const STORE_ID = 'gid://shopify/Location/73551085702';
    const RIDER_ID = 'gid://shopify/Location/73551184006';
    const referenceDocumentUri = `gid://trybuy/OrderPack/${orderId.split('/').pop()}`;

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
        
        console.log(`📦 Stock moved from Store to Rider for Order ${orderId}`);
        res.json({ success: true });
    } catch (err) { 
        console.error("❌ Pack Error:", err.message);
        res.status(500).send(err.message); 
    }
});

// PHASE 4: Final Settlement (Reserved -> Sold/Available)
app.post('/api/orders/settle', async (req, res) => {
    const { orderId, keptItemIds, returnedItemIds } = req.body;
    const STORE_ID = 'gid://shopify/Location/73551085702';
    const RIDER_ID = 'gid://shopify/Location/73551184006';
    const referenceDocumentUri = `gid://trybuy/OrderSettle/${orderId.split('/').pop()}`;

    const mutation = `
    mutation settle($rider: InventoryAdjustQuantitiesInput!, $store: InventoryAdjustQuantitiesInput!) {
      removeRider: inventoryAdjustQuantities(input: $rider) { userErrors { message } }
      returnStore: inventoryAdjustQuantities(input: $store) { userErrors { message } }
      tagsAdd(id: "${orderId}", tags: ["SETTLED"]) { node { id } }
      tagsRemove(id: "${orderId}", tags: ["IN_TRANSIT"]) { node { id } }
    }`;

    const variables = {
        rider: {
            reason: "other",
            name: "available",
            referenceDocumentUri,
            changes: [...keptItemIds, ...returnedItemIds].map(id => ({ inventoryItemId: id, locationId: RIDER_ID, delta: -1 }))
        },
        store: {
            reason: "other",
            name: "available",
            referenceDocumentUri,
            changes: returnedItemIds.map(id => ({ inventoryItemId: id, locationId: STORE_ID, delta: 1 }))
        }
    };

    try {
        await axios.post(SHOPIFY_API, { query: mutation, variables }, {
            headers: { 'X-Shopify-Access-Token': process.env.ACCESS_TOKEN }
        });
        console.log(`✅ Order ${orderId} settled.`);
        res.json({ success: true });
    } catch (err) { 
        console.error("❌ Settle Error:", err.message);
        res.status(500).send(err.message); 
    }
});

app.listen(PORT, () => console.log(`🚀 System Live on Port ${PORT}`));