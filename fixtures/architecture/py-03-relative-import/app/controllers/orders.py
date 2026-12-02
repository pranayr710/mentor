from app.services.orders import place_order
from ..repo.db import save

def post():
    return save(), place_order()
