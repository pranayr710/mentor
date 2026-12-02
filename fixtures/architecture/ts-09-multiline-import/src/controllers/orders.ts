import { placeOrder } from '../services/orders';
import {
  save,
} from '../repo/orders';
export const post = () => save() + placeOrder();
