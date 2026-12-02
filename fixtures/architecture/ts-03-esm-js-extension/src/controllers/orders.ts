import { placeOrder } from '../services/orders.js';
import { save } from '../repo/orders.js';
export const post = () => (save(), placeOrder());
