#!/usr/bin/env bash
# Tests for synology-setup.sh against temp directories, docker stubbed via PATH:
#   bash scripts/synology-setup.test.sh   (Linux; on Windows: docker run --rm -v "$PWD:/repo:ro" bash:5 bash /repo/scripts/synology-setup.test.sh)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT
mkdir -p "${TMP}/bin"
# docker run (legacy HKDF key) → a fixed 64-hex key; everything else succeeds silently
cat > "${TMP}/bin/docker" <<'EOF'
#!/usr/bin/env bash
[ "${1:-}" = "run" ] && printf 'ab%.0s' $(seq 32)
exit 0
EOF
chmod +x "${TMP}/bin/docker"

FAIL=0
check() {  # check DESCRIPTION COMMAND...
  if "${@:2}"; then echo "ok   - $1"; else echo "FAIL - $1"; FAIL=1; fi
}
run_setup() {  # run_setup BASE → output in BASE.log
  COREMAIL_BASE="$1" PATH="${TMP}/bin:${PATH}" bash "${HERE}/synology-setup.sh" > "$1.log" 2>&1 \
    || { echo "FAIL - setup exited $? for $1"; tail -5 "$1.log"; FAIL=1; }
}

# (a) fresh installation: random secrets, no legacy values
A="${TMP}/fresh"
run_setup "${A}"
check "fresh: random PEPPER" grep -Eq '^PEPPER=[0-9a-f]{64}$' "${A}/.env"
check "fresh: no legacy password" bash -c "! grep -q 'CoreMail2024!' '${A}/.env'"
check "fresh: BACKUP_ENCRYPTION_KEY" grep -q '^BACKUP_ENCRYPTION_KEY=' "${A}/.env"
check "fresh: data/backups created" test -d "${A}/data/backups"

# (b) existing installation with secrets/coremail.env: no legacy values in .env
B="${TMP}/with-secrets"
mkdir -p "${B}/data/postgres" "${B}/secrets"
touch "${B}/data/postgres/PG_VERSION"
printf 'PEPPER=real\nBACKUP_ENCRYPTION_KEY=real\n' > "${B}/secrets/coremail.env"
run_setup "${B}"
for k in POSTGRES_PASSWORD MINIO_ROOT_PASSWORD PEPPER JWT_SECRET MFA_ENCRYPTION_KEY BACKUP_ENCRYPTION_KEY; do
  check "with secrets: no ${k} in .env" bash -c "! grep -q '^${k}=' '${B}/.env'"
done
check "with secrets: note printed" grep -q 'container-managed secrets are kept' "${B}.log"

# (c) existing installation without secrets/coremail.env: legacy behaviour
C="${TMP}/legacy"
mkdir -p "${C}/data/postgres"
touch "${C}/data/postgres/PG_VERSION"
run_setup "${C}"
check "legacy: POSTGRES_PASSWORD default" grep -qx 'POSTGRES_PASSWORD=CoreMail2024!' "${C}/.env"
check "legacy: MINIO_ROOT_PASSWORD default" grep -qx 'MINIO_ROOT_PASSWORD=MinioSecret2024!' "${C}/.env"
check "legacy: PEPPER default" grep -qx 'PEPPER=CHANGE-ME-openssl-rand-hex-32' "${C}/.env"
check "legacy: pinned MFA key" grep -qx "MFA_ENCRYPTION_KEY=$(printf 'ab%.0s' $(seq 32))" "${C}/.env"
check "legacy: pinned backup key" grep -qx "BACKUP_ENCRYPTION_KEY=$(printf 'ab%.0s' $(seq 32))" "${C}/.env"
check "legacy: JWT_SECRET rotated" grep -Eq '^JWT_SECRET=[0-9a-f]{64}$' "${C}/.env"

exit "${FAIL}"
