"""Dev server for the wall: no caching, threaded, serves the page and only that.

It listens on every interface, and the directory also holds .git and notes."""

import http.server
import os
import sys

os.chdir(os.path.dirname(os.path.abspath(__file__)))

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8099


PAGE = {"/", "/index.html", "/app.js", "/style.css"}


class PageHandler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def send_head(self):
        if self.path.split("?")[0] not in PAGE:
            self.send_error(404)
            return None
        return super().send_head()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, must-revalidate")
        super().end_headers()


http.server.ThreadingHTTPServer.allow_reuse_address = True
httpd = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), PageHandler)
print(f"serving on http://0.0.0.0:{PORT}", flush=True)
httpd.serve_forever()
