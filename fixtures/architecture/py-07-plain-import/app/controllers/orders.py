from app.services.orders import place_order
import app.repo.db

def post():
    return app.repo.db.save(), place_order()
