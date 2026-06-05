# --- Build ---
FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# --- Runtime ---
FROM node:22-slim
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY package.json ./

# Optional: install AWS SDK only when needed (S3/SES support)
# RUN npm install --omit=dev @aws-sdk/client-s3 @aws-sdk/client-ses

ENV NODE_ENV=production
EXPOSE 8080
VOLUME ["/data"]

ENTRYPOINT ["node", "dist/cli.js"]
CMD ["run"]
