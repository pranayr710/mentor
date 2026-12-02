from app.services.orders import place_order

def post():
    from app.repo.db import save
    return save(), place_order()
