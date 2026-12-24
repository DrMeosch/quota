# The made-up providers of the end-to-end test. Hands its configuration to the app through a volume,
# because a bind mount would not work with a remote Docker host.
FROM node:26-alpine
COPY fake.ts e2e.yaml /app/
HEALTHCHECK --interval=30s --start-period=20s --start-interval=1s CMD nc -z 127.0.0.1 9000
CMD ["sh", "-c", "cp /app/e2e.yaml /config/quota.yaml && printf fake-openai-admin-key-1111 > /config/openai.key && exec node /app/fake.ts"]
