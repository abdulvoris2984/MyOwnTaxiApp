import { z } from "zod";
import { LatLon } from "./common";
import { DriverSnapshot, OrderStatus, VehicleSnapshot } from "./orders";
import { RouteStepItem } from "./routing";

export const TripRouteLeg = z.enum(["to_pickup", "to_dropoff"]);
export type TripRouteLeg = z.infer<typeof TripRouteLeg>;

export const TripRouteReason = z.enum(["initial", "start", "reroute"]);
export type TripRouteReason = z.infer<typeof TripRouteReason>;

export const TripFinalizeStatus = z.enum(["pending", "done", "failed"]);
export type TripFinalizeStatus = z.infer<typeof TripFinalizeStatus>;

export const TripCompleteReason = z.enum(["passenger_requested_early", "road_blocked", "emergency", "other"]);
export type TripCompleteReason = z.infer<typeof TripCompleteReason>;

export const TripRouteDto = z.object({
  version: z.number().int().positive(),
  leg: TripRouteLeg,
  reason: TripRouteReason,
  polyline6: z.string().min(1),
  distanceM: z.number().int().nonnegative(),
  durationS: z.number().int().nonnegative(),
  steps: z.array(RouteStepItem),
  createdAt: z.iso.datetime(),
});
export type TripRouteDto = z.infer<typeof TripRouteDto>;

export const TripProgressDto = z.object({
  routeVersion: z.number().int().nonnegative(),
  sM: z.number().nonnegative(),
  remainingM: z.number().nonnegative(),
  etaS: z.number().int().nonnegative(),
  crossTrackM: z.number().nonnegative(),
  offRoute: z.boolean(),
  lat: z.number(),
  lon: z.number(),
  bearing: z.number(),
  speedMps: z.number().nonnegative(),
  at: z.iso.datetime(),
});
export type TripProgressDto = z.infer<typeof TripProgressDto>;

export const TripWaitingDto = z.object({
  arrivedAt: z.iso.datetime(),
  freeEndsAt: z.iso.datetime(),
  freeWaitingS: z.number().int().nonnegative(),
  paidS: z.number().int().nonnegative(),
  ratePerMinMinor: z.number().int().nonnegative(),
});
export type TripWaitingDto = z.infer<typeof TripWaitingDto>;

export const TripSnapshotResponse = z.object({
  orderId: z.uuid(),
  status: OrderStatus,
  route: TripRouteDto.nullable(),
  progress: TripProgressDto.nullable(),
  waiting: TripWaitingDto.nullable(),
  pinEnabled: z.boolean(),
  pin: z.string().length(4).nullable(),
  rerouteCount: z.number().int().nonnegative(),
  finalizeStatus: TripFinalizeStatus.nullable(),
  actualDistanceM: z.number().int().nonnegative().nullable(),
  actualDurationS: z.number().int().nonnegative().nullable(),
  chat: z.object({
    unread: z.number().int().nonnegative(),
  }),
});
export type TripSnapshotResponse = z.infer<typeof TripSnapshotResponse>;

export const TripChatMessageDto = z.object({
  id: z.uuid(),
  orderId: z.uuid(),
  senderId: z.uuid(),
  senderRole: z.enum(["passenger", "driver", "system"]),
  text: z.string().min(1).max(1000),
  createdAt: z.iso.datetime(),
  deliveredAt: z.iso.datetime().nullable(),
  readAt: z.iso.datetime().nullable(),
  containsPhoneWarning: z.boolean().optional(),
});
export type TripChatMessageDto = z.infer<typeof TripChatMessageDto>;

export const SendChatMessageBody = z.object({
  id: z.uuid(),
  text: z.string().trim().min(1).max(1000),
});
export type SendChatMessageBody = z.infer<typeof SendChatMessageBody>;

export const ChatListResponse = z.object({
  items: z.array(TripChatMessageDto),
});
export type ChatListResponse = z.infer<typeof ChatListResponse>;

export const MarkChatReadBody = z.object({
  upToId: z.uuid(),
});
export type MarkChatReadBody = z.infer<typeof MarkChatReadBody>;

export const ShareLinkResponse = z.object({
  url: z.string(),
  token: z.string(),
  expiresAt: z.iso.datetime(),
});
export type ShareLinkResponse = z.infer<typeof ShareLinkResponse>;

export const PublicShareTripResponse = z.object({
  status: OrderStatus,
  driver: DriverSnapshot.nullable(),
  vehicle: VehicleSnapshot.nullable(),
  position: z
    .object({
      lat: z.number(),
      lon: z.number(),
      bearing: z.number(),
    })
    .nullable(),
  route: z
    .object({
      version: z.number().int().nonnegative(),
      leg: TripRouteLeg,
      polyline6: z.string(),
      distanceM: z.number().int().nonnegative(),
    })
    .nullable(),
  etaS: z.number().int().nonnegative().nullable(),
  expiresAt: z.iso.datetime(),
});
export type PublicShareTripResponse = z.infer<typeof PublicShareTripResponse>;

export const DriverStartOrderBody = z.object({
  pin: z
    .string()
    .regex(/^\d{4}$/)
    .optional(),
  location: LatLon.extend({ accuracyM: z.number().min(0).max(1000).optional() }).optional(),
  expectedVersion: z.number().int().positive().optional(),
});
export type DriverStartOrderBody = z.infer<typeof DriverStartOrderBody>;

export const DriverCompleteOrderBody = z.object({
  location: LatLon.extend({ accuracyM: z.number().min(0).max(1000).optional() }).optional(),
  reason: TripCompleteReason.nullable().optional(),
  expectedVersion: z.number().int().positive().optional(),
});
export type DriverCompleteOrderBody = z.infer<typeof DriverCompleteOrderBody>;

export const AdminTripInspectResponse = z.object({
  orderId: z.uuid(),
  status: OrderStatus,
  routes: z.array(TripRouteDto),
  rerouteCount: z.number().int().nonnegative(),
  arrivedDistanceM: z.number().int().nullable(),
  completedDistanceM: z.number().int().nullable(),
  completedFarFromDropoff: z.boolean(),
  completeReason: z.string().nullable(),
  waitingPaidS: z.number().int().nullable(),
  actualDistanceM: z.number().int().nullable(),
  actualDurationS: z.number().int().nullable(),
  matchedPolyline6: z.string().nullable(),
  matchConfidence: z.number().nullable(),
  gapBridgedM: z.number().int().nullable(),
  finalizeStatus: TripFinalizeStatus.nullable(),
  messages: z.array(TripChatMessageDto),
});
export type AdminTripInspectResponse = z.infer<typeof AdminTripInspectResponse>;
