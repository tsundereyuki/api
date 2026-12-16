FROM oven/bun:latest AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Deno: yt-dlp needs a JavaScript runtime to solve YouTube's player challenges.
FROM denoland/deno:bin AS deno

FROM oven/bun:latest
RUN apt-get update -qq \
  && apt-get install -y -qq --no-install-recommends git ffmpeg ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
COPY --from=deno /deno /usr/local/bin/deno
# yt-dlp standalone build (bundles its own Python and the YouTube challenge solver scripts).
RUN curl -fsSL -o /usr/local/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux \
  && chmod +x /usr/local/bin/yt-dlp \
  && deno --version && yt-dlp --version && ffmpeg -version | head -1
ENV NO_COLOR=1
ENV NODE_NO_COLORS=1
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
EXPOSE 3000
ENTRYPOINT ["/entrypoint.sh"]
