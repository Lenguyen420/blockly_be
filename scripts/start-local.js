import { bootstrap, logStartupError } from "../src/main.js";

process.env.NODE_ENV = "development";
process.env.VERCEL = "0";
process.env.TRUST_PROXY_HOPS = "0";
bootstrap().catch(logStartupError);
