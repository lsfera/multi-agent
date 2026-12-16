# The MCP reference time server, which speaks stdio only, behind mcp-proxy so it is reached over Streamable HTTP.
# The two need incompatible versions of the MCP library, so each has its own environment. The .txt files pin
# everything installed, dependencies too.
FROM python@sha256:f7fe79c2ed17558835aaeeaa1a5236a14834ce5341bd1ef89d93646b9feaa7b3
COPY proxy.txt server.txt /tmp/
RUN python -m venv /opt/proxy && /opt/proxy/bin/pip install --no-cache-dir -r /tmp/proxy.txt \
  && python -m venv /opt/server && /opt/server/bin/pip install --no-cache-dir -r /tmp/server.txt
USER nobody
EXPOSE 5000
ENTRYPOINT ["/opt/proxy/bin/mcp-proxy", "--host", "0.0.0.0", "--port", "5000", "--", "/opt/server/bin/mcp-server-time", "--local-timezone", "UTC"]
