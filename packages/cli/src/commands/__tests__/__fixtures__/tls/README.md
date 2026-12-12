# Test-only TLS material

Throwaway certificates for the mutual TLS tests in `redteam-targets-tls.test.ts`. They protect nothing and are not used anywhere else.

- `test-only-ca.pem`: a self-signed CA (its key was deleted after signing).
- `test-only-server.pem` / `.key`: a server certificate for `localhost` and `127.0.0.1`, signed by the CA.
- `test-only-client.pem` / `.key`: a client certificate signed by the CA; the key is encrypted with the passphrase `test-only-passphrase`.
- `test-only-client.p12`: the same client certificate and key as PKCS#12 (AES-256, same passphrase).

All are valid for 100 years. To make new ones, see the commit that added this folder.
