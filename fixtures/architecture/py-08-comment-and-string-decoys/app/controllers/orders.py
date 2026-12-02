"""Used to do: from app.repo.db import save"""
from app.services.orders import place_order
# from app.repo.db import save

def post():
    return place_order()
