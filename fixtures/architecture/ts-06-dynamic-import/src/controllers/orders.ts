import { placeOrder } from '../services/orders';
export async function post() {
  const repo = await import('../repo/orders');
  return repo.save() + placeOrder();
}
