import { Router } from "express";

import { getHealth, getInfo } from "../controllers/system.controller.js";

export const systemRouter = Router();

systemRouter.get("/health", getHealth);
systemRouter.get("/info", getInfo);
