from app.services.orders import place_order
import app.repo.db as store

def post():
    return store.save(), place_order()
