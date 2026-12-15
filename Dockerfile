FROM node:24-alpine
WORKDIR /app
# COPY . funciona nos dois layouts: com public/ e test/ em pastas ou com
# index.html, app.js e styles.css soltos na raiz (upload achatado no GitHub).
# O .dockerignore impede .env, dados e segredos de entrarem na imagem.
COPY . ./
RUN mkdir -p /app/data && chown -R node:node /app
USER node
ENV NODE_ENV=production PORT=3000 DATA_FILE=/app/data/db.json
EXPOSE 3000
CMD ["node", "server.js"]
