# Pre-baked base image for Snow CI on GitHub Actions (ghcr.io/snowyyyyyy1/snow-ci-base).
# Bundles fixed OS packages, pinned Vite+, Node, and pnpm so CI jobs skip apt-get and
# toolchain downloads without consuming GitHub Actions' 10 GB cache quota.
FROM ubuntu:24.04

ARG NODE_VERSION=26.13.1
ARG VP_VERSION=1.8.0

ENV DEBIAN_FRONTEND=noninteractive \
    VITE_PLUS_HOME=/opt/vite-plus \
    PATH=/opt/vite-plus/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

RUN apt-get update -o Acquire::Languages=none \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    jq \
    python3 \
    build-essential \
    pkg-config \
    libsecret-1-dev \
    xvfb \
    zstd \
    unzip \
    musl-tools \
  && rm -rf /var/lib/apt/lists/*

# Install Vite+ (pinned), pinned Node.js, and warm pnpm once into /opt/vite-plus.
RUN curl -fsSL https://vite.plus | env VP_VERSION="${VP_VERSION}" VP_HOME=/opt/vite-plus bash \
  && ln -s /opt/vite-plus /root/.vite-plus \
  && /opt/vite-plus/bin/vp env use "${NODE_VERSION}" \
  && /opt/vite-plus/bin/vp --version \
  && node --version
