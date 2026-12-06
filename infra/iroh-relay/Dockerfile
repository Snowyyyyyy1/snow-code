# syntax=docker/dockerfile:1
#
# Builds iroh-relay 1.6.0 (the version t3-iroh pins) from crates.io into a slim
# runtime image. The build context is this directory only:
#
#   docker build -t t3-iroh-relay:local infra/iroh-relay
#
# Pin both base images by digest before a production rollout.

FROM rust:1.100-bookworm AS build
RUN cargo install --locked --root /out iroh-relay@1.6.0 --features server

FROM debian:bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --uid 1000 --create-home relay
COPY --from=build /out/bin/iroh-relay /usr/local/bin/iroh-relay
USER relay
ENTRYPOINT ["iroh-relay", "--config-path", "/etc/iroh-relay/iroh-relay.toml"]
