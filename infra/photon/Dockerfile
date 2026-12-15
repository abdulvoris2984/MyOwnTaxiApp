FROM eclipse-temurin:21-jre-noble

ARG DEBIAN_FRONTEND=noninteractive
ARG PHOTON_VERSION=1.3.0

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      zstd \
    && rm -rf /var/lib/apt/lists/*

# Встроенный в Photon OpenSearch отказывается запускаться от root — создаём отдельного пользователя
RUN groupadd -g 9011 photon \
    && useradd -u 9011 -g photon -m -d /photon -s /bin/sh photon \
    && mkdir -p /data \
    && chown -R photon:photon /photon /data

WORKDIR /photon

RUN curl -fsSL "https://github.com/komoot/photon/releases/download/${PHOTON_VERSION}/photon-${PHOTON_VERSION}.jar" \
      -o /photon/photon.jar \
    && chown photon:photon /photon/photon.jar

COPY --chown=photon:photon entrypoint.sh /photon/entrypoint.sh
RUN sed -i 's/\r$//' /photon/entrypoint.sh && chmod +x /photon/entrypoint.sh

USER photon
EXPOSE 2322

ENTRYPOINT ["/photon/entrypoint.sh"]
