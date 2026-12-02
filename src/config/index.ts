
const config = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: Number(process.env.PORT ?? 3000),
  appName: process.env.APP_NAME ?? "AI Healthcare Voice Agent"
};

export default config;
