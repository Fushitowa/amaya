import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, X } from "lucide-react";
import teamPhoto from "../assets/images/about/devpic2.jpg";
import dev20 from "../assets/images/about/dev20.jpg";
import dev5 from "../assets/images/about/dev5.jpg";
import dev7 from "../assets/images/about/dev7.jpg";
import dev8 from "../assets/images/about/dev8.jpg";
import dev9 from "../assets/images/about/dev9.jpg";
import dev10 from "../assets/images/about/dev10.jpg";
import dev11 from "../assets/images/about/dev11.jpg";
import dev15 from "../assets/images/about/dev15.jpg";
import dev16 from "../assets/images/about/dev16.jpg";
import dev17 from "../assets/images/about/dev17.jpg";
import dev19 from "../assets/images/about/dev19.jpg";
import "../assets/css/BehindTheScenes.css";

const moments = [
  { src: dev20, alt: "Team members gathered at a local food stall", title: "Getting to know the shop", caption: "The team spent time at the shop to understand the people and place behind Amaya." },
  { src: dev5, alt: "A developer working on a laptop at a café", title: "Building between visits", caption: "A working session brings the website from idea to screen." },
  { src: dev7, alt: "A laptop showing the Amaya inventory interface during a team session", title: "Reviewing the experience", caption: "The team checks real screens together as the project takes shape." },
  { src: dev8, alt: "A laptop displaying code during development", title: "Into the code", caption: "A closer look at the code and tools behind the website." },
  { src: dev9, alt: "A laptop displaying the Amaya finance interface", title: "Checking the details", caption: "The team reviews the business tools and details that support Amaya." },
  { src: dev10, alt: "Two laptops open during a collaborative work session", title: "Working side by side", caption: "Different screens, shared focus, and plenty of collaboration." },
  { src: dev11, alt: "Team members looking at a laptop outdoors", title: "Ideas on the go", caption: "Planning and feedback can happen wherever the team gathers." },
  { src: dev15, alt: "A team member documenting a group discussion", title: "Capturing the process", caption: "A quick photo keeps a record of the conversations behind the work." },
  { src: dev16, alt: "Team members sharing feedback at the shop", title: "Sharing feedback", caption: "Listening and discussing helps the team understand what matters to the shop." },
  { src: dev17, alt: "Team members talking and taking notes during a visit", title: "Learning from the people", caption: "The team gathers context and notes before shaping the customer experience." },
  { src: dev19, alt: "A team member presenting an idea to others", title: "Making decisions together", caption: "Ideas are shared, discussed, and refined as a group." },
];

function BehindTheScenes() {
  const [selectedIndex, setSelectedIndex] = useState(null);
  const isLightboxOpen = selectedIndex !== null;

  useEffect(() => {
    if (!isLightboxOpen) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const handleKeyDown = (event) => {
      if (event.key === "Escape") setSelectedIndex(null);
      if (event.key === "ArrowRight") setSelectedIndex((current) => (current + 1) % moments.length);
      if (event.key === "ArrowLeft") setSelectedIndex((current) => (current - 1 + moments.length) % moments.length);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isLightboxOpen]);

  const changePhoto = (step) => {
    setSelectedIndex((current) => (current + step + moments.length) % moments.length);
  };

  const lightbox = isLightboxOpen
    ? createPortal(
        <div className="bts-lightbox" onClick={() => setSelectedIndex(null)}>
          <div className="bts-lightbox-dialog" role="dialog" aria-modal="true" aria-label={moments[selectedIndex].title} onClick={(event) => event.stopPropagation()}>
            <button className="bts-lightbox-close" type="button" aria-label="Close enlarged photo" onClick={() => setSelectedIndex(null)}><X size={22} /></button>
            <button className="bts-lightbox-arrow bts-lightbox-prev" type="button" aria-label="Show previous photo" onClick={() => changePhoto(-1)}><ArrowLeft size={22} /></button>
            <figure className="bts-lightbox-figure">
              <img src={moments[selectedIndex].src} alt={moments[selectedIndex].alt} />
              <figcaption><strong>{moments[selectedIndex].title}</strong><span>{moments[selectedIndex].caption}</span></figcaption>
            </figure>
            <button className="bts-lightbox-arrow bts-lightbox-next" type="button" aria-label="Show next photo" onClick={() => changePhoto(1)}><ArrowRight size={22} /></button>
          </div>
        </div>,
        document.body,
      )
    : null;

  return (
    <section className="bts-section" aria-labelledby="bts-title">
      <div className="bts-container">
        <header className="bts-heading">
          <span className="bts-kicker">The people and process</span>
          <h2 id="bts-title">Behind the Scenes</h2>
          <p>A look at the teamwork, ideas, and real moments that helped bring Amaya’s website to life.</p>
        </header>
        <article className="bts-team-card">
          <div className="bts-team-image"><img src={teamPhoto} alt="The Amaya website team standing together with their work" loading="lazy" /></div>
          <div className="bts-team-copy">
            <span className="bts-team-label">Meet the team</span>
            <h3>The Amaya Website Team</h3>
            <p>A shared effort to shape a welcoming online home for Amaya’s Drinks &amp; Bites, from early ideas through design, development, and testing.</p>
            <span className="bts-team-role">Design · Development · Testing</span>
          </div>
        </article>
        <div className="bts-gallery-heading">
          <div><span className="bts-kicker">A few moments along the way</span><h3>Our Work in Progress</h3></div>
          <p>Select a photo to view it larger.</p>
        </div>
        <div className="bts-gallery">
          {moments.map((photo, index) => (
            <button className="bts-photo-card" type="button" key={photo.src} onClick={() => setSelectedIndex(index)} aria-label={"Enlarge photo: " + photo.title}>
              <span className="bts-photo-image">
                <img src={photo.src} alt={photo.alt} loading="lazy" />
                <span className="bts-photo-zoom" aria-hidden="true">View photo</span>
              </span>
              <span className="bts-photo-copy"><strong>{photo.title}</strong><span>{photo.caption}</span></span>
            </button>
          ))}
        </div>
      </div>
      {lightbox}
    </section>
  );
}

export default BehindTheScenes;