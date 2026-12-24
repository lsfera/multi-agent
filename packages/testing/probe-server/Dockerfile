# A small MCP server that says what it can do from inside its container (packages/arc-mcp/test/confined.test.ts).
# requirements.txt pins everything installed, dependencies too.
FROM python:3.15-alpine@sha256:13776e2caf0d34b5e76aedb7cec8682d4912b694e2cfda15ec7391124c1d211b
COPY requirements.txt /tmp/
RUN pip install --no-cache-dir --disable-pip-version-check -r /tmp/requirements.txt
COPY server.py /app/server.py
EXPOSE 8000
ENTRYPOINT ["python", "/app/server.py"]
