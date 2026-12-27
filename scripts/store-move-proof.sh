#!/usr/bin/env bash
# Proves "all backups on the external storage" (docs/backup.md 5g) against real storages in containers:
# a Garage bucket whose key has no owner right as the storage of the configuration, then
#   1. a second S3-compatible storage (MinIO build) as the external storage, and
#   2. a folder as the external storage.
# Runs packages/backup-service/src/upload/store-move.proof.ts for each and removes the containers afterwards.
# Needs docker and node. PROOF_MB sets the size of the mail data (default 64).
set -euo pipefail

GARAGE_IMAGE="${GARAGE_IMAGE:-dxflrs/garage:v2.6.0}"
MINIO_IMAGE="${MINIO_IMAGE:-pgsty/minio:RELEASE.2026-08-04T00-00-00Z@sha256:b6bfe7239bfc83fb90d31612d9704d86039dd714f7904b3f1ad68f211e602372}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ID="cm-proof-$$"
WORK="$(mktemp -d)"
export MSYS_NO_PATHCONV=1 # Git Bash must not rewrite the paths inside the containers

cleanup() {
  docker rm -f "$ID-garage" "$ID-minio" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

rand() { node -e "console.log(require('crypto').randomBytes($1).toString('hex'))"; }
port() { docker port "$1" "$2" | head -1 | sed 's/.*://'; }
# The external storage is never reached at a loopback address: a private address of this host is used.
HOST_IP="${PROOF_HOST_IP:-$(node -e "const n=Object.values(require('os').networkInterfaces()).flat().find(i=>i.family==='IPv4'&&!i.internal&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address));console.log(n?n.address:'')")}"
[ -n "$HOST_IP" ] || { echo "no private IPv4 address found; set PROOF_HOST_IP" >&2; exit 1; }

cat > "$WORK/garage.toml" <<EOF
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "[::]:3901"
rpc_secret = "$(rand 32)"
[s3_api]
s3_region = "us-east-1"
api_bind_addr = "[::]:3900"
EOF
CONF="$WORK/garage.toml"
command -v cygpath >/dev/null && CONF="$(cygpath -m "$CONF")"

docker run -d --name "$ID-garage" -p 127.0.0.1::3900 --tmpfs /var/lib/garage -v "$CONF:/etc/garage.toml:ro" "$GARAGE_IMAGE" >/dev/null
MINIO_USER="proof$(rand 4)"; MINIO_PASS="$(rand 20)"
docker run -d --name "$ID-minio" -p "$HOST_IP::9000" -e MINIO_ROOT_USER="$MINIO_USER" -e MINIO_ROOT_PASSWORD="$MINIO_PASS" "$MINIO_IMAGE" server /data >/dev/null

g() { docker exec "$ID-garage" /garage "$@" 2>/dev/null; }
for _ in $(seq 1 30); do g status >/dev/null 2>&1 && break; sleep 1; done
NODE="$(g node id -q | cut -c1-16)"
g layout assign -z dc1 -c 5G "$NODE" >/dev/null
g layout apply --version 1 >/dev/null
g bucket create coremail-backups >/dev/null
KEY="$(g key create proof)"
# read and write only: the key of the live system has no owner right either
g bucket allow --read --write coremail-backups --key proof >/dev/null

export S3_ENDPOINT="http://127.0.0.1:$(port "$ID-garage" 3900)"
export S3_ACCESS_KEY="$(echo "$KEY" | sed -n 's/^Key ID: *//p')"
export S3_SECRET_KEY="$(echo "$KEY" | sed -n 's/^Secret key: *//p')"
export BACKUP_BUCKET=coremail-backups BACKUP_STORAGE_ALLOW_INSECURE=true
export BACKUP_ENCRYPTION_KEY="$(rand 32)"
export PROOF_S3_ENDPOINT="http://$HOST_IP:$(port "$ID-minio" 9000)" PROOF_S3_ACCESS_KEY="$MINIO_USER" PROOF_S3_SECRET_KEY="$MINIO_PASS" PROOF_S3_BUCKET=external-backups

cd "$ROOT/packages/backup-service"
# the bucket of the external storage (the service itself never creates anything there)
for _ in $(seq 1 30); do
  node -e "const{S3Client,CreateBucketCommand}=require('@aws-sdk/client-s3');new S3Client({endpoint:process.env.PROOF_S3_ENDPOINT,region:'us-east-1',forcePathStyle:true,credentials:{accessKeyId:process.env.PROOF_S3_ACCESS_KEY,secretAccessKey:process.env.PROOF_S3_SECRET_KEY}}).send(new CreateBucketCommand({Bucket:process.env.PROOF_S3_BUCKET})).then(()=>process.exit(0),()=>process.exit(1))" 2>/dev/null && break
  sleep 1
done

run() {
  echo "== external storage: $1"
  PROOF_TARGET="$1" node --import tsx --import ../storage/src/test-support/realtime-off.ts --test src/upload/store-move.proof.ts 2>&1 | grep -E "^PROOF|^# (pass|fail)|^ℹ (pass|fail)|^✖|^not ok|Error|expected|actual" || true
}
run s3
# a bucket of its own for the folder: the first run left its backups in the other one
g bucket create coremail-backups-2 >/dev/null
g bucket allow --read --write coremail-backups-2 --key proof >/dev/null
export BACKUP_BUCKET=coremail-backups-2
run folder
