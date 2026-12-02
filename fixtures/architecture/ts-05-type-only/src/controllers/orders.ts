import { placeOrder } from '../services/orders';
import type { OrderRow } from '../repo/orders';
export const post = (o: OrderRow) => placeOrder();
