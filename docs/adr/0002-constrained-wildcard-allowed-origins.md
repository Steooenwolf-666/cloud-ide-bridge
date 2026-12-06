# Constrained Wildcard Patterns in `allowedOrigins`

Cloud IDE portals frequently host the outer portal on one origin while routing each user's code-server Workbench Frame to a per-pod or per-session subdomain. We decided to extend `allowedOrigins` to accept constrained wildcard host patterns (e.g., `https://*.example.com`) alongside exact origins, requiring exact scheme and port matching, at least two domain labels after `*.` (rejecting `https://*.com`), and matching one or more subdomains without matching the bare root domain.

We rejected keeping `allowedOrigins` strictly exact-only (which forces every pod-per-subdomain deployment to author a custom `.mjs` adapter) and rejected auto-trusting any iframe origin discovered on the portal page (which would weaken frame-origin isolation against unexpected third-party frames).
