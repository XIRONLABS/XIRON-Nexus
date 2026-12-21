FROM node:22-alpine
WORKDIR /srv
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev
COPY src ./src
COPY scripts ./scripts
COPY supabase ./supabase
COPY public ./public
ENV NODE_ENV=production PORT=8787
EXPOSE 8787
USER node
CMD ["node", "src/index.mjs"]
