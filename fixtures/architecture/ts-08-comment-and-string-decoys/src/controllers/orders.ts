import { placeOrder } from '../services/orders';
// TODO: was `import { save } from '../repo/orders'`
const doc = "import { save } from '../repo/orders'";
export const post = () => placeOrder() + doc.length;
