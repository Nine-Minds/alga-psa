import type { Config } from "tailwindcss";
import typography from '@tailwindcss/typography';
import containerQueries from '@tailwindcss/container-queries';
import { UI_HEIGHTS, UI_PADDINGS, UI_SPACING, UI_WIDTHS } from '../packages/ui/src/lib/uiSizes';

const MONOSPACE = ['var(--font-mono)', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'];

const config: Config = {
  darkMode: 'class',
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
    // EE UI lives outside this package but is imported via Next's `externalDir`.
    "../ee/server/src/**/*.{js,ts,jsx,tsx,mdx}",

    // Monorepo UI sources consumed by the Next.js app. A package missing from this
    // list is not a small problem: Tailwind never emits its classes, so arbitrary
    // values like bg-[rgb(var(--color-card))] silently produce no rule at all and the
    // element renders unstyled. msp-composition (28 components), user-activities (28),
    // client-portal-composition and reporting were all missing.
    // Monorepo UI sources consumed by the Next.js app. Keep this list explicit to avoid
    // accidentally scanning `node_modules` and to reduce Tailwind's file-watching workload.
    "../packages/{ui,ui-kit,client-portal,client-portal-composition,clients,tickets,projects,scheduling,surveys,assets,documents,integrations,billing,inventory,auth,workflows,onboarding,opportunities,tags,jobs,notifications,reference-data,reporting,tenancy,users,user-activities,msp-composition,ee,sla,list-views}/src/**/*.{jsx,tsx,mdx}",

    // A small number of `.ts` files contain Tailwind class strings (not JSX). Include them
    // explicitly rather than enabling a broad `**/*.ts` glob.
    "../packages/scheduling/src/components/technician-dispatch/utils.ts",
    "../packages/tickets/src/actions/optimizedTicketActions.ts",
    "../packages/core/src/lib/projectBillingStatus.ts",
    "../packages/ui/src/components/overlayFrame.ts",
  ],
  theme: {
    extend: {
      // The named sizes and distances; values in globals.css, rules in
      // docs/ui/design_guidelines.md ("Sizes and spacing").
      spacing: UI_SPACING,
      padding: UI_PADDINGS,
      height: UI_HEIGHTS,
      minHeight: UI_HEIGHTS,
      width: { ...UI_HEIGHTS, ...UI_WIDTHS },
      minWidth: UI_HEIGHTS,
      fontFamily: {
        sans: [
          'var(--font-inter)',
          'ui-sans-serif',
          'system-ui',
          '-apple-system',
          'BlinkMacSystemFont',
          'Segoe UI',
          'Roboto',
          'Helvetica',
          'Arial',
          'sans-serif',
        ],
        // Screens write font-code or font-identifier, never font-mono
        // (docs/ui/design_guidelines.md#typeface).
        mono: MONOSPACE,
        code: MONOSPACE,
        identifier: MONOSPACE,
      },
      fontSize: {
        // One deliberate caption tier below text-xs (12px): used for uppercase
        // column headers, micro tags/badges, and small captions. Replaces the
        // ad-hoc text-[10px]/text-[11px] magic numbers so "small" has a single
        // defined rung instead of three indistinguishable ones.
        '2xs': ['0.6875rem', { lineHeight: '0.875rem' }], // 11px / 14px
      },
      gridTemplateColumns: {
        '24': 'repeat(24, minmax(0, 1fr))',
        '96': 'repeat(96, minmax(0, 1fr))',
      },
      textColor: {
        main: {
          base: 'rgb(var(--color-text-base))',
          50: 'rgb(var(--color-text-50))',
          100: 'rgb(var(--color-text-100))',
          200: 'rgb(var(--color-text-200))',
          300: 'rgb(var(--color-text-300))',
          400: 'rgb(var(--color-text-400))',
          500: 'rgb(var(--color-text-500))',
          600: 'rgb(var(--color-text-600))',
          700: 'rgb(var(--color-text-700))',
          800: 'rgb(var(--color-text-800))',
          900: 'rgb(var(--color-text-900))',
        },
      },
      colors: {
        // Base semantic colors for UI components
        border: 'rgb(var(--color-border-200))',
        background: 'rgb(var(--color-background) / <alpha-value>)',
        foreground: 'rgb(var(--color-text-900))',
        muted: {
          DEFAULT: 'rgb(var(--color-border-100))',
          foreground: 'rgb(var(--color-text-500))',
        },
        // Status colors
        success: {
          DEFAULT: 'rgb(var(--color-status-success) / <alpha-value>)',
          foreground: 'rgb(var(--color-status-success-foreground) / <alpha-value>)',
        },
        warning: {
          DEFAULT: 'rgb(var(--color-status-warning) / <alpha-value>)',
          foreground: 'rgb(var(--color-status-warning-foreground) / <alpha-value>)',
        },
        error: {
          DEFAULT: 'rgb(var(--color-status-error) / <alpha-value>)',
          foreground: 'rgb(var(--color-status-error-foreground) / <alpha-value>)',
        },
        card: 'rgb(var(--color-card) / <alpha-value>)',
        'card-foreground': 'rgb(var(--color-text-900))',
        primary: {
          DEFAULT: 'rgb(var(--color-primary-500) / <alpha-value>)',
          foreground: 'rgb(var(--color-primary-50) / <alpha-value>)',
          50: 'rgb(var(--color-primary-50) / <alpha-value>)',
          100: 'rgb(var(--color-primary-100) / <alpha-value>)',
          200: 'rgb(var(--color-primary-200) / <alpha-value>)',
          300: 'rgb(var(--color-primary-300) / <alpha-value>)',
          400: 'rgb(var(--color-primary-400) / <alpha-value>)',
          500: 'rgb(var(--color-primary-500) / <alpha-value>)',
          600: 'rgb(var(--color-primary-600) / <alpha-value>)',
          700: 'rgb(var(--color-primary-700) / <alpha-value>)',
          800: 'rgb(var(--color-primary-800) / <alpha-value>)',
          900: 'rgb(var(--color-primary-900) / <alpha-value>)',
        },
        secondary: {
          DEFAULT: 'rgb(var(--color-secondary-500) / <alpha-value>)',
          foreground: 'rgb(var(--color-secondary-900) / <alpha-value>)',
          50: 'rgb(var(--color-secondary-50) / <alpha-value>)',
          100: 'rgb(var(--color-secondary-100) / <alpha-value>)',
          200: 'rgb(var(--color-secondary-200) / <alpha-value>)',
          300: 'rgb(var(--color-secondary-300) / <alpha-value>)',
          400: 'rgb(var(--color-secondary-400) / <alpha-value>)',
          500: 'rgb(var(--color-secondary-500) / <alpha-value>)',
          600: 'rgb(var(--color-secondary-600) / <alpha-value>)',
          700: 'rgb(var(--color-secondary-700) / <alpha-value>)',
          800: 'rgb(var(--color-secondary-800) / <alpha-value>)',
          900: 'rgb(var(--color-secondary-900) / <alpha-value>)',
        },
        accent: {
          DEFAULT: 'rgb(var(--color-accent-500) / <alpha-value>)',
          foreground: 'rgb(var(--color-accent-900) / <alpha-value>)',
          50: 'rgb(var(--color-accent-50) / <alpha-value>)',
          100: 'rgb(var(--color-accent-100) / <alpha-value>)',
          200: 'rgb(var(--color-accent-200) / <alpha-value>)',
          300: 'rgb(var(--color-accent-300) / <alpha-value>)',
          400: 'rgb(var(--color-accent-400) / <alpha-value>)',
          500: 'rgb(var(--color-accent-500) / <alpha-value>)',
          600: 'rgb(var(--color-accent-600) / <alpha-value>)',
          700: 'rgb(var(--color-accent-700) / <alpha-value>)',
          800: 'rgb(var(--color-accent-800) / <alpha-value>)',
          900: 'rgb(var(--color-accent-900) / <alpha-value>)',
        },
        sidebar: {
          bg: 'rgb(var(--color-sidebar-bg) / <alpha-value>)',
          text: 'rgb(var(--color-sidebar-text) / <alpha-value>)',
          hover: 'rgb(var(--color-sidebar-hover) / <alpha-value>)',
          icon: 'rgb(var(--color-sidebar-icon) / <alpha-value>)',
        },
        header: {
          bg: 'rgb(var(--color-header-bg) / <alpha-value>)',
          text: 'rgb(var(--color-header-text) / <alpha-value>)',
          border: 'rgb(var(--color-header-border) / <alpha-value>)',
          icon: 'rgb(var(--color-sidebar-icon) / <alpha-value>)',
        },
        subMenu: {
          bg: 'rgb(var(--color-submenu-bg) / <alpha-value>)',
          text: 'rgb(var(--color-submenu-text) / <alpha-value>)',
          hover: 'rgb(var(--color-submenu-hover) / <alpha-value>)',
          icon: 'rgb(var(--color-submenu-icon) / <alpha-value>)',
        },
        // Table row colors
        'table-row-alt': 'rgb(var(--color-table-row-alt) / <alpha-value>)',
        'table-hover': 'rgb(var(--color-table-hover) / <alpha-value>)',
        'table-selected': 'rgb(var(--color-table-selected) / <alpha-value>)',
        'table-status-approved': 'rgb(var(--color-table-status-approved) / <alpha-value>)',
        'table-status-warning': 'rgb(var(--color-table-status-warning) / <alpha-value>)',
        // Add destructive colors based on assumed CSS variables
        destructive: 'rgb(var(--color-destructive) / <alpha-value>)',
        'destructive-foreground': 'rgb(var(--color-destructive-foreground) / <alpha-value>)',
        // Alert background colors — clean opaque tints per theme
        'alert-destructive-bg': 'rgb(var(--color-alert-destructive-bg))',
        'alert-warning-bg': 'rgb(var(--color-alert-warning-bg))',
        'alert-success-bg': 'rgb(var(--color-alert-success-bg))',
        'alert-info-bg': 'rgb(var(--color-alert-info-bg))',
        'alert-default-bg': 'rgb(var(--color-alert-default-bg))',
      },
      backgroundColor: { // Extend background colors specifically
        destructive: 'rgb(var(--color-destructive) / <alpha-value>)',
      },
      borderRadius: {
        sm: 'var(--radius-sm)',
        md: 'var(--radius-md)',
        lg: 'var(--radius-lg)',
      },
      transitionDuration: {
        fast: 'var(--duration-fast)',
        normal: 'var(--duration-normal)',
        slow: 'var(--duration-slow)',
      },
      borderColor: {
        // A border with no colour class follows the palette instead of Tailwind's fixed gray-200.
        DEFAULT: 'rgb(var(--color-border-200))',
        main: {
          base: 'rgb(var(--color-border-base))',
          50: 'rgb(var(--color-border-50))',
          100: 'rgb(var(--color-border-100))',
          200: 'rgb(var(--color-border-200))',
          300: 'rgb(var(--color-border-300))',
          400: 'rgb(var(--color-border-400))',
          500: 'rgb(var(--color-border-500))',
          600: 'rgb(var(--color-border-600))',
          700: 'rgb(var(--color-border-700))',
          800: 'rgb(var(--color-border-800))',
          900: 'rgb(var(--color-border-900))',
        },
      },
    },
  },

  plugins: [
    typography,
    containerQueries,
  ],
};
export default config;
