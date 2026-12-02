import { useState } from "react";
import { Link, NavLink } from "react-router-dom";
import { Menu as MenuIcon, X } from "lucide-react";
import { useBusiness } from "../context/BusinessContext.jsx";
import amayaLogo from "../assets/images/amayalogo.png";

function Header() {
  const { businessSettings } = useBusiness() || {};
  const [mobileOpen, setMobileOpen] = useState(false);
  const closeMobile = () => setMobileOpen(false);

  return (
    <header className="amaya-header">
      <div className="amaya-header-inner">
        <Link to="/" className="amaya-brand" aria-label="Amaya's Drinks and Bites home">
          <img src={amayaLogo} alt="" />
          <span><strong>Amaya&apos;s</strong><small>DRINKS &amp; BITES</small></span>
        </Link>

        <button
          type="button"
          className="amaya-mobile-toggle"
          aria-label={mobileOpen ? "Close navigation" : "Open navigation"}
          aria-expanded={mobileOpen}
          onClick={() => setMobileOpen((open) => !open)}
        >
          {mobileOpen ? <X size={21} /> : <MenuIcon size={21} />}
        </button>

        <nav className={`amaya-nav ${mobileOpen ? "is-open" : ""}`} aria-label="Main navigation">
          <NavLink to="/" end onClick={closeMobile}>Home</NavLink>
          <NavLink to="/menu" onClick={closeMobile}>Menu</NavLink>
          <NavLink to="/about" onClick={closeMobile}>About</NavLink>
          <NavLink to="/contact" onClick={closeMobile}>Contact</NavLink>
          {businessSettings?.isTemporarilyClosed && <span className="amaya-closed-pill">Temporarily Closed</span>}
        </nav>
      </div>
    </header>
  );
}

export default Header;
