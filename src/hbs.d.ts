declare module "*.hbs?raw" {
  const content: string;
  export default content;
}

// Flue's build pipeline uses Vite, which imports text assets via the ?raw suffix
declare module "*.sql?raw" {
  const content: string;
  export default content;
}
