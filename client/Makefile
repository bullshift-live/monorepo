SHELL := /bin/bash
.ONESHELL:
.PHONY: dev vite simulator install up down

dev:
	@set -emu
	node_modules/.bin/vite --strictPort &
	vite_pid=$$!
	sim_pid=
	cleanup() {
		kill -- -$$vite_pid 2>/dev/null || true
		if [[ -n "$$sim_pid" ]]; then kill -- -$$sim_pid 2>/dev/null || true; fi
		wait || true
	}
	trap cleanup EXIT
	trap "exit 130" INT
	trap "exit 143" TERM
	for ((i=0; i<100; i++)); do
		kill -0 $$vite_pid || { wait $$vite_pid; exit 1; }
		if curl -fsS http://127.0.0.1:5173/@vite/client -o /dev/null 2>/dev/null; then break; fi
		sleep 0.1
	done
	(( i < 100 )) || { echo "Vite startup timed out" >&2; exit 1; }
	node scripts/simulator.mjs &
	sim_pid=$$!
	wait -n

install:
	pnpm install --frozen-lockfile

vite:
	exec node_modules/.bin/vite --strictPort

simulator:
	exec node scripts/simulator.mjs

up:
	docker compose --env-file ../backend/.env up --build --watch

down:
	docker compose --env-file ../backend/.env down

.PHONY: dev-token e2e
dev-token:
	@docker compose --env-file ../backend/.env exec -T backend node scripts/dev-account.cjs

e2e:
	@set -eu
	export E2E_ACCESS_TOKEN
	E2E_ACCESS_TOKEN=$$(docker compose --env-file ../backend/.env exec -T backend node scripts/dev-account.cjs)
	cleanup() {
		docker compose --env-file ../backend/.env exec -T -e E2E_ACCESS_TOKEN backend node -e 'fetch("http://127.0.0.1:8000/api/me", {method:"DELETE", headers:{Authorization:"Bearer "+process.env.E2E_ACCESS_TOKEN}}).then(r=>{if (!r.ok) process.exitCode=1}).catch(()=>{process.exitCode=1})'
	}
	trap cleanup EXIT
	pnpm test:e2e

.PHONY: e2e-local
e2e-local:
	@set -eu
	compose=(docker compose -p "hacaton-e2e-$$$$" -f compose.e2e.yaml)
	cleanup() { "$${compose[@]}" down --volumes; }
	trap cleanup EXIT
	"$${compose[@]}" up -d --build --wait
	export E2E_BASE_URL E2E_ACCESS_TOKEN E2E_DETERMINISTIC_STT=1 E2E_REQUIRE_CALENDAR=1
	E2E_BASE_URL="http://$$("$${compose[@]}" port client 5173)"
	E2E_ACCESS_TOKEN=$$("$${compose[@]}" exec -T backend node scripts/dev-account.cjs)
	pnpm test:e2e
