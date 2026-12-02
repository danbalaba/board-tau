"use server";

import { markNotificationsAsRead as internalMarkNotificationsAsRead, type NotificationType } from "@/services/notification";

export async function markNotificationsAsReadAction(type?: NotificationType) {
  return internalMarkNotificationsAsRead(type);
}
