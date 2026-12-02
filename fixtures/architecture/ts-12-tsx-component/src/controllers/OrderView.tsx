import { save } from '../repo/orders';
export const OrderView = () => <button onClick={() => save()}>Save</button>;
