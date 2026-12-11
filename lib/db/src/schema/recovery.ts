import { integer, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { usersTable } from "./users";

export const recoveryCodesTable = pgTable("recovery_codes", {
  hash: text("hash").primaryKey(),
  userId: integer("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  replacementPhone: text("replacement_phone"),
});

export const recoveryRequestsTable = pgTable("recovery_requests", {
  id: serial("id").primaryKey(),
  phone: text("phone"),
  contact: text("contact").notNull(),
  reason: text("reason").notNull(),
  status: text("status").notNull().default("pending"),
  userId: integer("user_id").references(() => usersTable.id, { onDelete: "set null" }),
  reviewerId: integer("reviewer_id").references(() => usersTable.id, { onDelete: "set null" }),
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
});

export const recoveryLimitsTable = pgTable("recovery_limits", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

export const recoveryReviewsTable = pgTable("recovery_reviews", {
  id: serial("id").primaryKey(),
  requestId: integer("request_id").notNull().references(() => recoveryRequestsTable.id, { onDelete:"cascade" }),
  reviewerId: integer("reviewer_id").references(() => usersTable.id, { onDelete:"set null" }),
  decision: text("decision").notNull(),
  note: text("note").notNull(),
  createdAt: timestamp("created_at", { withTimezone:true }).notNull().defaultNow(),
});
