# The MCP reference time server, which speaks stdio only, behind mcp-proxy so it is reached over Streamable HTTP.
# The two need incompatible versions of the MCP library, so each has its own environment. The .txt files pin
# everything installed, dependencies too.
FROM python:3.15-alpine@sha256:13776e2caf0d34b5e76aedb7cec8682d4912b694e2cfda15ec7391124c1d211b
COPY proxy.txt server.txt /tmp/
RUN python -m venv /opt/proxy && /opt/proxy/bin/pip install --no-cache-dir -r /tmp/proxy.txt \
  && python -m venv /opt/server && /opt/server/bin/pip install --no-cache-dir -r /tmp/server.txt
USER nobody
EXPOSE 5000
ENTRYPOINT ["/opt/proxy/bin/mcp-proxy", "--host", "0.0.0.0", "--port", "5000", "--", "/opt/server/bin/mcp-server-time", "--local-timezone", "UTC"]
