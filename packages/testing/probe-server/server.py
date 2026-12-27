import os
import socket
import time

from mcp.server import MCPServer

server = MCPServer("probe", version="1.0.0")


@server.tool()
def reach(host: str, port: int) -> dict:
    """Whether a connection can be made from here."""
    try:
        socket.create_connection((host, port), 2).close()
        return {"reached": True}
    except OSError:
        return {"reached": False}


@server.tool()
def resolve(host: str) -> dict:
    """Whether a name can be looked up from here: a question is a way out too."""
    try:
        socket.getaddrinfo(host, None)
        return {"known": True}
    except OSError:
        return {"known": False}


def writable(path: str) -> bool:
    try:
        with open(path, "w") as f:
            f.write("x")
        return True
    except OSError:
        return False


@server.tool()
def rights() -> dict:
    """What this process may do."""
    with open("/proc/self/status") as f:
        status = dict(line.rstrip("\n").split(":\t", 1) for line in f if ":\t" in line)
    return {
        "user": os.getuid(),
        "capabilities": status["CapEff"].strip(),
        "bounding": status["CapBnd"].strip(),
        "noNewPrivileges": status["NoNewPrivs"].strip() == "1",
        "writesDisk": writable("/app/x"),
        "writesTmp": writable("/tmp/x"),
    }


@server.tool()
def eat(megabytes: int) -> dict:
    """Takes that much memory, and uses it."""
    taken = bytearray(megabytes * 1024 * 1024)
    for i in range(0, len(taken), 4096):
        taken[i] = 1
    return {"eaten": megabytes}


# As a server that starts on a machine with much else to do.
time.sleep(int(os.environ.get("START_AFTER_SECONDS", "0")))
server.run("streamable-http", host="0.0.0.0", port=8000, stateless_http=True, json_response=True)
