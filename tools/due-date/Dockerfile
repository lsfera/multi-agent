# To change what the tool needs, change requirements.in and run, in this folder:
#   docker build --target lock --output . .
# It writes requirements.txt: every package with its version and hash, none of them younger than a day.
FROM python:3.15-alpine@sha256:13776e2caf0d34b5e76aedb7cec8682d4912b694e2cfda15ec7391124c1d211b AS base

FROM base AS locking
RUN pip install --no-cache-dir --disable-pip-version-check --root-user-action=ignore uv==0.14.0
COPY requirements.in ./
RUN uv pip compile --quiet --generate-hashes --python-platform linux --exclude-newer "1 day" --no-header \
  --no-annotate -o /out/requirements.txt requirements.in
FROM scratch AS lock
COPY --from=locking /out/requirements.txt /

FROM base
COPY requirements.txt /tmp/
RUN pip install --no-cache-dir --disable-pip-version-check --root-user-action=ignore --require-hashes \
  -r /tmp/requirements.txt
WORKDIR /app
COPY entry.json server.py tool.py ./
# The platform runs it as this user on a disk that cannot be written to, and so does `pnpm author check-tool`.
USER 65532:65532
ENV PYTHONDONTWRITEBYTECODE=1
ENTRYPOINT ["python", "/app/server.py"]
