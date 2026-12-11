import { Router, type IRouter } from "express";
import recoveryRouter from "./recovery";
import healthRouter from "./health";
import authRouter from "./auth";
import usersRouter from "./users";
import walletsRouter from "./wallets";
import transactionsRouter from "./transactions";
import routesTransportRouter from "./routes-transport";
import vehiclesRouter from "./vehicles";
import tripsRouter from "./trips";
import statsRouter from "./stats";
import { requireAuth } from "../middleware/auth";

const router: IRouter = Router();

// ── Public ──
router.use(healthRouter);
router.use(recoveryRouter);
router.use(authRouter); // login / register / setup-pin are public; /auth/me and /auth/set-pin guard themselves

// ── Everything below requires a valid token ──
router.use(requireAuth);
router.use(usersRouter);
router.use(walletsRouter);
router.use(transactionsRouter);
router.use(routesTransportRouter);
router.use(vehiclesRouter);
router.use(tripsRouter);
router.use(statsRouter);

export default router;
