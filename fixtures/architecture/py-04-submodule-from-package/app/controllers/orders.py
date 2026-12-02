from app.services.orders import place_order
from app.repo import db

def post():
    return db.save(), place_order()
