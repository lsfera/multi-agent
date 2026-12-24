# A small MCP server that says what it can do from inside its container (packages/arc-mcp/test/confined.test.ts).
# requirements.txt pins everything installed, dependencies too.
FROM python:3.14-alpine@sha256:f7fe79c2ed17558835aaeeaa1a5236a14834ce5341bd1ef89d93646b9feaa7b3
COPY requirements.txt /tmp/
RUN pip install --no-cache-dir --disable-pip-version-check -r /tmp/requirements.txt
COPY server.py /app/server.py
EXPOSE 8000
ENTRYPOINT ["python", "/app/server.py"]
