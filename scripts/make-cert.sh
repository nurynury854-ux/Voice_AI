#!/bin/sh
# Self-signed certificate for local HTTPS.
#
# Browsers only allow microphone access on a secure page. localhost counts as
# secure, but a phone reaching this Mac over the LAN does not — so testing on a
# real phone needs HTTPS, and for local testing that means a self-signed cert.
#
# The phone will show a certificate warning. Accept it; it is your own machine.

set -e
DIR="$(cd "$(dirname "$0")/.." && pwd)/certs"
mkdir -p "$DIR"

LAN_IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || echo 127.0.0.1)

openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -keyout "$DIR/key.pem" -out "$DIR/cert.pem" \
  -subj "/CN=$LAN_IP" \
  -addext "subjectAltName=IP:$LAN_IP,IP:127.0.0.1,DNS:localhost" \
  2>/dev/null

echo ""
echo "  Certificate created for $LAN_IP (valid 365 days)"
echo "  Start the server with:  npm run serve:https"
echo "  Then open on the phone: https://$LAN_IP:3443"
echo ""
