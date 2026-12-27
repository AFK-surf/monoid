FROM alpine:3.23@sha256:85fe1e81d6758c208f3e1eed4338a1997e19d4be002d4dd32d3100c9a8c010a0
# The iroh-relay Beijing's and Hong Kong's run, from still.fail's branch of iroh (station/native/mesh/Cargo.toml's
# iroh-relay rev; .github/workflows/relay.yml puts it in the releases bucket): a packet that waited 200 ms for a slow
# client dropped, not queued for seconds; it knows `access.signed_token` (relay-entrypoint.sh's RELAY_ACCESS). Change it
# with that rev.
RUN apk add --no-cache ca-certificates curl \
    && curl --fail --location --retry 3 \
       https://app.still.fail/releases/relay/iroh-relay-e1056f31d98d69a50fe079d153b46eda73f6b314-linux-x64 \
       -o /usr/local/bin/iroh-relay \
    && echo '2e66cc6f31a574ff55c5c535fc57098a200ac6ed0169b8ce1e8dd3650db8809e  /usr/local/bin/iroh-relay' | sha256sum -c - \
    && chmod 755 /usr/local/bin/iroh-relay \
    && apk del curl
COPY relay-entrypoint.sh /usr/local/bin/relay-entrypoint
RUN chmod 755 /usr/local/bin/relay-entrypoint && adduser -D relay
USER relay
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/relay-entrypoint"]
