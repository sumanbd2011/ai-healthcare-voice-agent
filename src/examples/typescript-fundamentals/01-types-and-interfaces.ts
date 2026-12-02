/**
 * Topic: type aliases, interfaces and optional properties.
 * Run all examples with: npm run examples
 */

// A type alias gives a name to any type: primitives, unions, tuples, objects...
type PatientId = string;
type PhoneNumber = string;
type Coordinates = [latitude: number, longitude: number];

// An interface describes the shape of an object. It can be extended.
interface Person {
  firstName: string;
  lastName: string;
  phone?: PhoneNumber; // optional: may be missing (type is PhoneNumber | undefined)
}

interface Patient extends Person {
  readonly id: PatientId; // readonly: cannot be reassigned after creation
  dateOfBirth: string;
  preferredLanguage?: "en" | "es";
}

// Type aliases can do the same with intersection (&).
type Clinic = {
  name: string;
  location: Coordinates;
};

type ClinicWithPhone = Clinic & { phone: PhoneNumber };

function formatPatientName(patient: Patient): string {
  return `${patient.lastName}, ${patient.firstName}`;
}

function describeContact(person: Person): string {
  // Optional properties must be checked before use; `??` supplies a fallback.
  return person.phone ?? "No phone on file";
}

export function runTypesAndInterfacesExample(): void {
  const patient: Patient = {
    id: "demo-patient-1",
    firstName: "Alex",
    lastName: "Sample",
    dateOfBirth: "1990-01-01",
  };

  // patient.id = "other"; // Error: Cannot assign to 'id' because it is a read-only property.

  const clinic: ClinicWithPhone = {
    name: "Demo Clinic",
    location: [40.7128, -74.006],
    phone: "+1-555-0100",
  };

  console.log("Patient name:", formatPatientName(patient));
  console.log("Patient contact:", describeContact(patient));
  console.log("Clinic:", clinic.name, "at", clinic.location.join(", "));
}
