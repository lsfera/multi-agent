# DRAFT task runner. Goal: one entry point so CI and local use the same commands (not yet true).
default:
    @just --list

# Tier 1: Compose stand-ins. Run from the HOST; inside the devcontainer they already run
# (docker-outside-of-docker would resolve bind mounts against host paths).
up:
    docker compose -f deploy/compose/docker-compose.yml up -d

down:
    docker compose -f deploy/compose/docker-compose.yml down

# Contracts
proto-lint:
    cd contracts && buf lint

proto-breaking:
    cd contracts && buf breaking --against '../.git#branch=main,subdir=contracts'

proto-gen:
    cd contracts && buf generate   # fails until buf.gen.yaml exists (target languages open)

# Policy tests (needs cedar CLI)
policy-test:
    cedar validate --schema policy/schema.cedarschema --schema-format cedar --policies policy/baseline.cedar
    # TODO: add `cedar authorize` cases (policy/tests/*.json), incl. a read tool and a write tool without approval

# Tier 2: k3d cluster for egress lock-down, network policy and gateway tests
# NOTE: k3d under docker-outside-of-docker needs kubeconfig/network handling [Unverified]
k3d-up:
    k3d cluster create agent-platform --agents 1 --servers 1

k3d-down:
    k3d cluster delete agent-platform

# Everything that must pass on every merge
check: proto-lint policy-test
    @echo "extend with: pnpm -r test, uv run pytest, conformance suite"
