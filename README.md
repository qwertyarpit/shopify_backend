# Shopify Try & Buy Workflow

This project implements a custom "Try & Buy" workflow for Shopify, efficiently managing the Try and Buy feature between internal Ops and a Rider Delivery App. It allows customers to order items, have similar items (upsize/downsize/recommendations) added by Ops, and then decide at the doorstep which items to keep or return.

##  Features

*Separate locations for shop and transit orders to amnage inventory efficiently.*

### for Ops Team (Dashboard)
*   **Order Management**: View orders tagged with `TRY_AND_BUY`.
*   **Smart Expansion**: Automatically fetch "Original" line items.
*   **Upsell/Cross-sell**: Add "Extra Items" (similar sizes, recommendations) to the order *without* charging the customer yet. These items are tracked via Shopify Metafields.
*   **Quick Pack**: One-click "Pack & Assign Rider" button that:
    *   Moves inventory from **Store** to **Rider Transit** location.
    *   Activates inventory at the Rider location to ensure tracking.
    *   Updates order status to `IN_TRANSIT`.

### for Riders (Mobile App)
*   **Delivery Manifest**: View assigned orders and all items (Original + Extras) in the kit.
*   **Price Transparency**: See the price of each item.
*   **Live Settlement**:
    *   Select items the customer keeps (Buy).
    *   Unselected items are marked as Returned.
    *   Real-time "Total to Collect" calculation.
*   **Inventory Sync**: Automatically updates Shopify inventory:
    *   **Kept Items**: Reduced from Rider location (Sold).
    *   **Returned Items**: Moved from Rider location back to Store location.

## Tech Stack
*   **Backend**: Node.js, Express
*   **API**: Shopify Admin GraphQL API
*   **Frontend**: Vanilla HTML/JS (Lightweight, fast)
*   **NGrok**: To establish tunnel between localhost and Shopify webhooks.

## Setup & Run

1.  **Install Dependencies**
    ```bash
    npm install
    ```

2.  **Environment Variables**
    Create a `.env` file with:
    ```
    SHOP_URL=your-shop.myshopify.com
    ACCESS_TOKEN=your_admin_api_token
    ```

3.  **Start Server**
    ```bash
    node server.js
    ```
    Server runs on `http://localhost:3000`.

4.  **Access Interfaces**
    *   **Ops Dashboard**: `http://localhost:3000/ops.html`
    *   **Rider App**: `http://localhost:3000/rider.html`

##  Key Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/orders` | Fetch `TRY_AND_BUY` or `IN_TRANSIT` orders with full item details + prices. |
| `POST` | `/api/orders/add-item` | Add a variant (recommendation) to an order via Metafields. |
| `GET` | `/api/products/recommendations` | Get list of recommended products. |
| `POST` | `/api/orders/pack` | Move stock Store -> Rider & Activate items at Rider loc. |
| `POST` | `/api/orders/settle` | Finalize transaction. Kept -> Sold; Returned -> Store (with Activation). |

## 🧪 Simulation Flow
1.  **Customer** places order on Shopify (tagged `TRY_AND_BUY`).
2.  **Ops** sees order in Dashboard, adds a size Up and a size Down.
3.  **Ops** clicks "Pack". Inventory moves to Rider.
4.  **Rider** arrives at customer. Customer tries 3 items, keeps 1.
5.  **Rider** selects the 1 kept item in App and clicks "Complete Delivery".
6.  **System** deducts 1 item from stock, returns 2 items to Store stock. All automated.
