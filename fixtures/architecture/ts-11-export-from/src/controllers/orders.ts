import { placeOrder } from '../services/orders';
export { save } from '../repo/orders';
export const post = () => placeOrder();
