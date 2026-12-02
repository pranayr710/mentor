from app.services.orders import place_order
from app.repo.db import (
    save,
)

def post():
    return save(), place_order()
