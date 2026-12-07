import { ValidationException } from "../../node-base/utils";

const industries = [
  "construction", "technology", "professional-services", "creative-media",
  "retail", "manufacturing", "healthcare", "education", "finance",
  "hospitality", "nonprofit", "other",
];
const teamSizes = ["1", "2-10", "11-50", "51-200", "201+"];
const regionNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

export function readCompanyProfile(input: Record<string, unknown>) {
  const fields = {
    country: optionalText(input.country, "Country", 2)?.toUpperCase(),
    industry: optionalText(input.industry, "Industry", 64),
    teamSize: optionalText(input.teamSize, "Team size", 12),
    phone: optionalText(input.phone, "Company phone", 32),
    website: optionalText(input.website, "Website", 500),
  };
  if (fields.country !== undefined && (!/^[A-Z]{2}$/.test(fields.country) || fields.country === "ZZ" || !regionNames.of(fields.country)))
    throw new ValidationException("Choose a valid country");
  if (fields.industry && !industries.includes(fields.industry))
    throw new ValidationException("Choose an industry from the list");
  if (fields.teamSize && !teamSizes.includes(fields.teamSize))
    throw new ValidationException("Choose a team size from the list");
  if (fields.phone) {
    const digits = fields.phone.replace(/\D/g, "");
    if (!/^\+?[\d\s().-]+$/.test(fields.phone) || digits.length < 7 || digits.length > 15)
      throw new ValidationException("Enter a valid company phone number");
  }
  if (fields.website) {
    try {
      const website = /^[a-z][a-z\d+.-]*:/i.test(fields.website) ? fields.website : `https://${fields.website}`;
      const url = new URL(website);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !url.hostname.includes("."))
        throw new Error("Invalid website");
      fields.website = url.href;
    } catch {
      throw new ValidationException("Enter a valid website, such as example.com");
    }
  }
  return fields;
}

function optionalText(value: unknown, label: string, maxLength: number) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length > maxLength)
    throw new ValidationException(`Enter a valid ${label.toLowerCase()}`);
  return value.trim();
}
