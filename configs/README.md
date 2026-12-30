# configs/

Drop WireGuard client configs here. One file = one egress = one route prefix.

```
configs/us-21.conf     →  route prefix /us-21/
configs/de-frankfurt.conf  →  route prefix /de-frankfurt/
```

The provisioner picks up new files within a few seconds: it starts a WireGuard
container for the file and a worker attached to that container's network
namespace, then the dashboard lists the config. Deleting the file removes both.

Optional metadata next to a config, used by the quality check:

```json
// configs/us-21.json
{ "label": "US, New York", "expectIp": "11.11.11.34", "expectCountry": "US" }
```

Rules:

- `*.conf` files are gitignored. Never commit them, they hold private keys.
- The file name becomes the route prefix. Letters, digits and dashes only.
- A Proton WireGuard config works as exported; no editing needed.
