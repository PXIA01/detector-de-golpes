FROM node:24-alpine
WORKDIR /app
# COPY . funciona nos dois layouts: com public/ e test/ em pastas ou com
# index.html, app.js e styles.css soltos na raiz (upload achatado no GitHub).
# O .dockerignore impede .env, dados e segredos de entrarem na imagem.
COPY . ./
RUN mkdir -p /data && chown -R node:node /app /data
USER node
ENV NODE_ENV=production PORT=3000 DATA_FILE=/data/db.json
EXPOSE 3000
VOLUME ["/data"]
CMD ["node", "server.js"]
