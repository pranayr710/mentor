const { placeOrder } = require('../services/orders');
const { save } = require('../repo/orders');
module.exports = () => save() + placeOrder();
