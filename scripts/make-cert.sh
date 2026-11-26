#!/bin/sh
# Creates a self-signed certificate for LAN testing, so a phone can open the app
# over HTTPS and be allowed to use its camera. Uses only the local openssl.
#
#   sh scripts/make-cert.sh 192.168.1.42
#
# Then restart the server; it switches to HTTPS automatically when it finds
# certs/cert.pem and certs/key.pem.

set -e
IP="${1:-}"

if [ -z "$IP" ]; then
  echo "usage: sh scripts/make-cert.sh <your-lan-ip>"
  echo "find it with: hostname -I   (Linux)  /  ipconfig getifaddr en0  (macOS)"
  exit 1
fi

DIR="$(cd "$(dirname "$0")/.." && pwd)/certs"
mkdir -p "$DIR"

cat > "$DIR/openssl.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = v3
prompt = no
[dn]
CN = $IP
[v3]
subjectAltName = @alt
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
[alt]
IP.1 = $IP
IP.2 = 127.0.0.1
DNS.1 = localhost
EOF

openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -keyout "$DIR/key.pem" -out "$DIR/cert.pem" \
  -config "$DIR/openssl.cnf" 2>/dev/null

echo "created:"
echo "  $DIR/cert.pem"
echo "  $DIR/key.pem   (valid for $IP, 127.0.0.1 and localhost)"
echo
echo "Restart the server, then on the phone open https://$IP:8080"
echo "Your browser will warn about the self-signed certificate — accept it once."
