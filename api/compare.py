from http.server import BaseHTTPRequestHandler

from main import make_routes


class handler(make_routes(hosted=True), BaseHTTPRequestHandler):
    pass
