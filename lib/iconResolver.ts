import React from 'react';
import {
  Sparkles,
  Sparkle,
  ShieldCheck,
  ShieldAlert,
  Camera,
  Lock,
  Key,
  Zap,
  AlertTriangle,
  HeartPulse,
  Waves,
  Flame,
  Bell,
  Shield,
  UserCheck,
  Clock,
  Users,
  UserX,
  PawPrint,
  CigaretteOff,
  WineOff,
  Store,
  ShoppingBag,
  Wifi,
  Wind,
  Fan,
  Droplets,
  WashingMachine,
  Utensils,
  Refrigerator,
  Microwave,
  Car,
  Bus,
  Dumbbell,
  BookOpen,
  Book,
  Bed,
  BedDouble,
  BedSingle,
  Bath,
  Trees,
  Blinds,
  Tv,
  Building2,
  Ban,
  CheckCircle2,
  Check,
  X,
  Info,
  HelpCircle,
  FileText,
  MapPin,
  Compass,
  DoorOpen,
  Star,
  BadgeCheck,
  Warehouse,
  Bike,
  CircleDot,
  Sun,
  Snowflake,
  Thermometer,
  Sofa,
  Droplet,
  User,
  Wrench,
  UtensilsCrossed,
  ShowerHead,
  Laptop,
  Monitor,
  Plug,
  Router,
  Archive,
  Square,
  CreditCard,
  Wallet,
  Coins,
  KeyRound,
  Fingerprint,
  AlertCircle,
  Cross,
  DoorClosed,
  Home,
  Hotel,
  Sprout,
  Building,
  Layers,
  LayoutGrid,
  Tag,
  GraduationCap,
  Coffee,
  Lamp,
  Shirt,
  Package,
  Phone,
  Mail,
  MessageSquare,
  Calendar,
  Volume2,
  VolumeX,
} from 'lucide-react';

// Static Icon Map enables full tree-shaking (avoiding `import * as LucideIcons` which bundles 1,500+ icons)
const STATIC_ICON_MAP: Record<string, React.ComponentType<any>> = {
  Sparkles,
  Sparkle,
  ShieldCheck,
  ShieldAlert,
  Camera,
  Lock,
  Key,
  Zap,
  AlertTriangle,
  HeartPulse,
  Waves,
  Flame,
  Bell,
  Shield,
  UserCheck,
  Clock,
  Users,
  UserX,
  PawPrint,
  CigaretteOff,
  WineOff,
  Store,
  ShoppingBag,
  Wifi,
  Wind,
  Fan,
  Droplets,
  WashingMachine,
  Utensils,
  Refrigerator,
  Microwave,
  Car,
  Bus,
  Dumbbell,
  BookOpen,
  Book,
  Bed,
  BedDouble,
  BedSingle,
  Bath,
  Trees,
  Blinds,
  Tv,
  Building2,
  Ban,
  CheckCircle2,
  Check,
  X,
  Info,
  HelpCircle,
  FileText,
  MapPin,
  Compass,
  DoorOpen,
  Star,
  BadgeCheck,
  Warehouse,
  Bike,
  CircleDot,
  Sun,
  Snowflake,
  Thermometer,
  Sofa,
  Droplet,
  User,
  Wrench,
  UtensilsCrossed,
  ShowerHead,
  Laptop,
  Monitor,
  Plug,
  Router,
  Archive,
  Square,
  CreditCard,
  Wallet,
  Coins,
  KeyRound,
  Fingerprint,
  AlertCircle,
  Cross,
  DoorClosed,
  Home,
  Hotel,
  Sprout,
  Building,
  Layers,
  LayoutGrid,
  Tag,
  GraduationCap,
  Coffee,
  Lamp,
  Shirt,
  Package,
  Phone,
  Mail,
  MessageSquare,
  Calendar,
  Volume2,
  VolumeX,
};

const LOWERCASE_ICON_MAP: Record<string, React.ComponentType<any>> = Object.fromEntries(
  Object.entries(STATIC_ICON_MAP).map(([key, icon]) => [key.toLowerCase(), icon])
);

// Common keyword fallback map for attributes, features, rules, and amenities
const FEATURE_ICON_KEYWORD_MAP: [RegExp, string][] = [
  // Security & Safety
  [/24\/7|security guard|guard/i, 'ShieldCheck'],
  [/cctv|camera|surveillance/i, 'Camera'],
  [/keycard|rfid|door lock|smart lock|digital lock/i, 'Lock'],
  [/emergency hallway|emergency light|hallway light/i, 'Zap'],
  [/emergency/i, 'AlertTriangle'],
  [/first aid|medical|firstaid/i, 'HeartPulse'],
  [/flood-free|flood free|flood/i, 'Waves'],
  [/fire extinguisher|fire safety|fire alarm|fire/i, 'Flame'],
  [/smoke detector|smoke alarm/i, 'Flame'],
  [/alarm|security system/i, 'Bell'],
  [/fence|gated/i, 'Shield'],

  // Rules & Policies
  [/visitor|guest/i, 'UserCheck'],
  [/curfew/i, 'Clock'],
  [/female only|male only|gender/i, 'Users'],
  [/pet/i, 'PawPrint'],
  [/smoke|smoking/i, 'CigaretteOff'],
  [/alcohol|drinking/i, 'WineOff'],

  // Shared Amenities & Comfort
  [/convenience store|sari-sari|sari sari|store|shop/i, 'Store'],
  [/carinderia|eatery/i, 'Utensils'],
  [/water refilling|water tank|water pump|poso/i, 'Droplets'],
  [/wifi|wi-fi|internet/i, 'Wifi'],
  [/aircon|air conditioning|ac\b|cooling/i, 'Wind'],
  [/fan/i, 'Fan'],
  [/shower|water heater|hot water/i, 'Droplets'],
  [/laundry|washing machine|washer/i, 'WashingMachine'],
  [/kitchen|cooking|dining/i, 'Utensils'],
  [/fridge|refrigerator/i, 'Refrigerator'],
  [/microwave/i, 'Microwave'],
  [/parking|garage/i, 'Car'],
  [/pool|swimming/i, 'Waves'],
  [/gym|fitness/i, 'Dumbbell'],
  [/study|desk|table/i, 'BookOpen'],
  [/bed|mattress/i, 'Bed'],
  [/balcony|veranda|terrace|roof deck|garden/i, 'Trees'],
  [/curtain|blinds/i, 'Blinds'],
  [/tv|television/i, 'Tv'],
  [/elevator|lift/i, 'Building2'],
  [/caretaker|housekeeping|maintenance/i, 'UserCheck'],
  [/generator|power/i, 'Zap'],
];

/**
 * Safely resolves a Lucide Icon component dynamically by its exact string name set in the database (e.g., "Wifi", "ShieldCheck", "User", "Users", "Building"),
 * or by intelligent keyword matching against common feature & amenity names.
 */
export function getDynamicIcon(iconName?: string | null, fallbackIcon: any = Sparkles): React.ComponentType<any> {
  const fallback = typeof fallbackIcon === 'string'
    ? (STATIC_ICON_MAP[fallbackIcon] || LOWERCASE_ICON_MAP[fallbackIcon.toLowerCase()] || Sparkles)
    : fallbackIcon || Sparkles;

  if (!iconName) {
    return fallback;
  }

  const rawStr = String(iconName).trim();
  let labelPart = rawStr;
  let iconPart = '';

  if (rawStr.includes('|')) {
    const parts = rawStr.split('|');
    labelPart = parts[0].trim();
    iconPart = parts[1]?.trim() || '';
  }

  // Helper to test if a key resolves to a valid non-Sparkles Lucide icon
  const getSpecificIcon = (key?: string | null) => {
    if (!key || key === 'Sparkles' || key === 'Sparkle') return null;

    if (STATIC_ICON_MAP[key]) return STATIC_ICON_MAP[key];

    const lower = key.toLowerCase();
    if (LOWERCASE_ICON_MAP[lower] && LOWERCASE_ICON_MAP[lower] !== Sparkles) {
      return LOWERCASE_ICON_MAP[lower];
    }

    // PascalCase lookup
    const pascal = key
      .replace(/(?:^|[\s-_])([a-z0-9])/gi, (_, char) => char.toUpperCase())
      .replace(/[\s-_]/g, '');
    if (STATIC_ICON_MAP[pascal]) return STATIC_ICON_MAP[pascal];
    if (LOWERCASE_ICON_MAP[pascal.toLowerCase()] && LOWERCASE_ICON_MAP[pascal.toLowerCase()] !== Sparkles) {
      return LOWERCASE_ICON_MAP[pascal.toLowerCase()];
    }

    return null;
  };

  // Helper to check keyword matches on a text string
  const getKeywordIcon = (text: string) => {
    if (!text) return null;
    for (const [pattern, lucideKey] of FEATURE_ICON_KEYWORD_MAP) {
      if (pattern.test(text)) {
        if (STATIC_ICON_MAP[lucideKey]) return STATIC_ICON_MAP[lucideKey];
      }
    }
    return null;
  };

  // 1. If an explicit icon part was provided (e.g. "Label|Camera"), try resolving it first if it's not generic Sparkles
  if (iconPart) {
    const explicitIcon = getSpecificIcon(iconPart);
    if (explicitIcon) return explicitIcon;
  }

  // 2. Perform keyword matching on the human label (e.g. "24/7 Security Guard", "CCTV Cameras", "RFID Keycard Door Lock")
  const keywordIcon = getKeywordIcon(labelPart);
  if (keywordIcon) return keywordIcon;

  // 3. Try resolving the labelPart itself directly if it happens to be a valid Lucide icon name (e.g. "Wifi", "ShieldCheck", "Building")
  const directLabelIcon = getSpecificIcon(labelPart);
  if (directLabelIcon) return directLabelIcon;

  // 4. Final fallback
  return fallback;
}
