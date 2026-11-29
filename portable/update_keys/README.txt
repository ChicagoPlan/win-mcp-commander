Put the PUBLIC signing key(s) here as <keyId>.pem (Ed25519). Updates are accepted only when the
release manifest is signed by one of these keys. Public keys are not secret.
If this folder has no .pem file, updates are disabled (the built-in core keeps running).
Create a key pair with: node tools/keygen.mjs --private <private.pem> --public-dir portable/update_keys
Keep the private key out of the repository and out of the zip.
