export type UserProfile = {
  name: string;
  email?: string;
  role: string;
  photo?: string;
};

const DEFAULT_PROFILE: UserProfile = {
  name: 'Guest Researcher',
  role: 'Guest Researcher',
};

export function readUserProfile(): UserProfile {
  return DEFAULT_PROFILE;
}

export function getProfileInitials(name: string): string {
  if (name === DEFAULT_PROFILE.name) return 'R';
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'R';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}
